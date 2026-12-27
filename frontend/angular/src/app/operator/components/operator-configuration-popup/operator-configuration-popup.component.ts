import { OperatorConfigurationControls } from '@common/app/operator/components/operator-configuration-controls';
import { OnInit } from '@angular/core';
import {OperatorEmailConfigurationComponent} from '../operator-email-configuration/operator-email-configuration.component';
import {Component,ChangeDetectionStrategy,computed,inject,output,OnDestroy} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {MatIconModule} from '@angular/material/icon';
import {IndicatorComponent,ImageCarouselComponent,FormFlowComponent,LinkInputComponent,AppMenuComponent,PopupComponent,type PopupModel,I18nPipe} from '@fssrepository/myscoutee-components';
import {OperatorWorkspaceStore} from '@common/app/shared/ui/context/stores/operator/operator-workspace.store';
@Component({selector:'app-operator-configuration-popup',standalone:true,
 imports:[OperatorEmailConfigurationComponent,FormsModule,MatIconModule,IndicatorComponent,ImageCarouselComponent,FormFlowComponent,LinkInputComponent,AppMenuComponent,PopupComponent,I18nPipe],
 templateUrl:'./operator-configuration-popup.component.html',styleUrl:'./operator-configuration-popup.component.scss',changeDetection:ChangeDetectionStrategy.OnPush})
export class OperatorConfigurationPopupComponent extends OperatorConfigurationControls<OperatorWorkspaceStore> implements OnInit, OnDestroy {
 readonly closed=output<void>();
 ngOnInit():void{this.workspace.clearFeedback();void this.workspace.loadConfiguration();}
 ngOnDestroy():void{this.workspace.clearConfigurationCredentialDrafts();this.workspace.clearFeedback();}
 protected readonly popup = computed<PopupModel>(() => ({
   title: 'operator.action.configuration', subtitle: 'operator.configuration.subtitle',
   ariaLabel: 'operator.action.configuration', closeAriaLabel: 'operator.popup.close',
   size: 'wide', height: 'full', mobilePresentation: 'fullscreen',
   headerTone: 'accent', headerPalette: 'blue', backdropTone: 'dim',
   bodyLayout: 'default', onClose: () => this.closed.emit()
 }));

  protected override readonly workspace = inject(OperatorWorkspaceStore);
}
